// Auto-extracted canonical Monopoly board & card definitions (identical to frontend)
export const COLOR_GROUPS = {
        brown:     { name: 'Brown',       hex: '#8B4513', pastel: '#f5ebe4', size: 2 },
        lightblue: { name: 'Light Blue',  hex: '#38BDF8', pastel: '#e0f2fe', size: 3 },
        pink:      { name: 'Pink',        hex: '#EC4899', pastel: '#fce7f3', size: 3 },
        orange:    { name: 'Orange',      hex: '#F97316', pastel: '#ffedd5', size: 3 },
        red:       { name: 'Red',         hex: '#EF4444', pastel: '#fee2e2', size: 3 },
        yellow:    { name: 'Yellow',      hex: '#EAB308', pastel: '#fef9c3', size: 3 },
        green:     { name: 'Green',       hex: '#16A34A', pastel: '#dcfce7', size: 3 },
        darkblue:  { name: 'Dark Blue',   hex: '#1D4ED8', pastel: '#dbeafe', size: 2 },
        railroad:  { name: 'Railroads',   hex: '#334155', pastel: '#f1f5f9', size: 4 },
        utility:   { name: 'Utilities',   hex: '#0D9488', pastel: '#ccfbf1', size: 2 }
      };

export const PLAYER_COLORS = [
        { id: 0, name: 'Red',    hex: '#DC2626', light: '#FEF2F2', border: '#FCA5A5', text: '#991B1B' },
        { id: 1, name: 'Blue',   hex: '#2563EB', light: '#EFF6FF', border: '#93C5FD', text: '#1E40AF' },
        { id: 2, name: 'Green',  hex: '#16A34A', light: '#F0FDF4', border: '#86EFAC', text: '#166534' },
        { id: 3, name: 'Yellow', hex: '#D97706', light: '#FFFBEB', border: '#FCD34D', text: '#92400E' }
      ];

export const BOARD_SPACES = [
        { index: 0,  name: 'GO',                     type: 'go' },
        { index: 1,  name: 'Mediterranean Avenue',   type: 'property', group: 'brown',     price: 60,  mortgage: 30,  houseCost: 50,  rents: [2, 10, 30, 90, 160, 250] },
        { index: 2,  name: 'Community Chest',        type: 'chest' },
        { index: 3,  name: 'Baltic Avenue',          type: 'property', group: 'brown',     price: 60,  mortgage: 30,  houseCost: 50,  rents: [4, 20, 60, 180, 320, 450] },
        { index: 4,  name: 'Income Tax',             type: 'tax',      taxAmount: 200 },
        { index: 5,  name: 'Reading Railroad',       type: 'railroad', group: 'railroad',  price: 200, mortgage: 100, rents: [25, 50, 100, 200] },
        { index: 6,  name: 'Oriental Avenue',        type: 'property', group: 'lightblue', price: 100, mortgage: 50,  houseCost: 50,  rents: [6, 30, 90, 270, 400, 550] },
        { index: 7,  name: 'Chance',                 type: 'chance' },
        { index: 8,  name: 'Vermont Avenue',         type: 'property', group: 'lightblue', price: 100, mortgage: 50,  houseCost: 50,  rents: [6, 30, 90, 270, 400, 550] },
        { index: 9,  name: 'Connecticut Avenue',     type: 'property', group: 'lightblue', price: 120, mortgage: 60,  houseCost: 50,  rents: [8, 40, 100, 300, 450, 600] },
        { index: 10, name: 'Jail / Just Visiting',   type: 'jail' },
        { index: 11, name: 'St. Charles Place',      type: 'property', group: 'pink',      price: 140, mortgage: 70,  houseCost: 100, rents: [10, 50, 150, 450, 625, 750] },
        { index: 12, name: 'Electric Company',       type: 'utility',  group: 'utility',   price: 150, mortgage: 75 },
        { index: 13, name: 'States Avenue',          type: 'property', group: 'pink',      price: 140, mortgage: 70,  houseCost: 100, rents: [10, 50, 150, 450, 625, 750] },
        { index: 14, name: 'Virginia Avenue',        type: 'property', group: 'pink',      price: 160, mortgage: 80,  houseCost: 100, rents: [12, 60, 180, 500, 700, 900] },
        { index: 15, name: 'Pennsylvania Railroad',  type: 'railroad', group: 'railroad',  price: 200, mortgage: 100, rents: [25, 50, 100, 200] },
        { index: 16, name: 'St. James Place',        type: 'property', group: 'orange',    price: 180, mortgage: 90,  houseCost: 100, rents: [14, 70, 200, 550, 750, 950] },
        { index: 17, name: 'Community Chest',        type: 'chest' },
        { index: 18, name: 'Tennessee Avenue',       type: 'property', group: 'orange',    price: 180, mortgage: 90,  houseCost: 100, rents: [14, 70, 200, 550, 750, 950] },
        { index: 19, name: 'New York Avenue',        type: 'property', group: 'orange',    price: 200, mortgage: 100, houseCost: 100, rents: [16, 80, 220, 600, 800, 1000] },
        { index: 20, name: 'Free Parking',           type: 'parking' },
        { index: 21, name: 'Kentucky Avenue',        type: 'property', group: 'red',       price: 220, mortgage: 110, houseCost: 150, rents: [18, 90, 250, 700, 875, 1050] },
        { index: 22, name: 'Chance',                 type: 'chance' },
        { index: 23, name: 'Indiana Avenue',         type: 'property', group: 'red',       price: 220, mortgage: 110, houseCost: 150, rents: [18, 90, 250, 700, 875, 1050] },
        { index: 24, name: 'Illinois Avenue',        type: 'property', group: 'red',       price: 240, mortgage: 120, houseCost: 150, rents: [20, 100, 300, 750, 925, 1100] },
        { index: 25, name: 'B&O Railroad',           type: 'railroad', group: 'railroad',  price: 200, mortgage: 100, rents: [25, 50, 100, 200] },
        { index: 26, name: 'Atlantic Avenue',        type: 'property', group: 'yellow',    price: 260, mortgage: 130, houseCost: 150, rents: [22, 110, 330, 800, 975, 1150] },
        { index: 27, name: 'Ventnor Avenue',         type: 'property', group: 'yellow',    price: 260, mortgage: 130, houseCost: 150, rents: [22, 110, 330, 800, 975, 1150] },
        { index: 28, name: 'Water Works',            type: 'utility',  group: 'utility',   price: 150, mortgage: 75 },
        { index: 29, name: 'Marvin Gardens',         type: 'property', group: 'yellow',    price: 280, mortgage: 140, houseCost: 150, rents: [24, 120, 360, 850, 1025, 1200] },
        { index: 30, name: 'Go To Jail',             type: 'gotojail' },
        { index: 31, name: 'Pacific Avenue',         type: 'property', group: 'green',     price: 300, mortgage: 150, houseCost: 200, rents: [26, 130, 390, 900, 1100, 1275] },
        { index: 32, name: 'North Carolina Avenue',  type: 'property', group: 'green',     price: 300, mortgage: 150, houseCost: 200, rents: [26, 130, 390, 900, 1100, 1275] },
        { index: 33, name: 'Community Chest',        type: 'chest' },
        { index: 34, name: 'Pennsylvania Avenue',    type: 'property', group: 'green',     price: 320, mortgage: 160, houseCost: 200, rents: [28, 150, 450, 1000, 1200, 1400] },
        { index: 35, name: 'Short Line Railroad',    type: 'railroad', group: 'railroad',  price: 200, mortgage: 100, rents: [25, 50, 100, 200] },
        { index: 36, name: 'Chance',                 type: 'chance' },
        { index: 37, name: 'Park Place',             type: 'property', group: 'darkblue',  price: 350, mortgage: 175, houseCost: 200, rents: [35, 175, 500, 1100, 1300, 1500] },
        { index: 38, name: 'Luxury Tax',             type: 'tax',      taxAmount: 100 },
        { index: 39, name: 'Boardwalk',              type: 'property', group: 'darkblue',  price: 400, mortgage: 200, houseCost: 200, rents: [50, 200, 600, 1400, 1700, 2000] }
      ];

export const CHANCE_CARDS = [
        { id: 'ch1',  title: 'Advance to GO',                   text: 'Advance to GO. Collect ₹200.', action: 'move_to', target: 0, collectGo: true },
        { id: 'ch2',  title: 'Advance to Illinois Avenue',      text: 'Advance to Illinois Avenue. If you pass GO, collect ₹200.', action: 'move_to', target: 24, collectGo: true },
        { id: 'ch3',  title: 'Advance to St. Charles Place',    text: 'Advance to St. Charles Place. If you pass GO, collect ₹200.', action: 'move_to', target: 11, collectGo: true },
        { id: 'ch4',  title: 'Advance to Nearest Utility',      text: 'Advance to the nearest Utility. If unowned, you may buy it. If owned, throw dice and pay owner 10 times amount thrown.', action: 'nearest_utility' },
        { id: 'ch5',  title: 'Advance to Nearest Railroad',     text: 'Advance to the nearest Railroad. If unowned, you may buy it. If owned, pay owner twice the rental.', action: 'nearest_railroad' },
        { id: 'ch6',  title: 'Advance to Nearest Railroad',     text: 'Advance to the nearest Railroad. If unowned, you may buy it. If owned, pay owner twice the rental.', action: 'nearest_railroad' },
        { id: 'ch7',  title: 'Bank Dividend',                   text: 'Bank pays you dividend of ₹50.', action: 'receive', amount: 50 },
        { id: 'ch8',  title: 'Get Out of Jail Free',            text: 'Get Out of Jail Free. This card may be kept until needed or traded.', action: 'goojf', deck: 'chance' },
        { id: 'ch9',  title: 'Go Back 3 Spaces',                text: 'Go back 3 spaces.', action: 'move_back', steps: 3 },
        { id: 'ch10', title: 'Go Directly to Jail',             text: 'Go to Jail. Go directly to Jail, do not pass GO, do not collect ₹200.', action: 'gotojail' },
        { id: 'ch11', title: 'General Property Repairs',        text: 'Make general repairs on all your property: pay ₹25 for each house and ₹100 for each hotel.', action: 'repairs', houseRate: 25, hotelRate: 100 },
        { id: 'ch12', title: 'Speeding Fine',                   text: 'Speeding fine: Pay ₹15.', action: 'pay', amount: 15 },
        { id: 'ch13', title: 'Trip to Reading Railroad',        text: 'Take a trip to Reading Railroad. If you pass GO, collect ₹200.', action: 'move_to', target: 5, collectGo: true },
        { id: 'ch14', title: 'Walk on the Boardwalk',           text: 'Advance to Boardwalk.', action: 'move_to', target: 39, collectGo: true },
        { id: 'ch15', title: 'Chairman of the Board',           text: 'You have been elected Chairman of the Board. Pay each active player ₹50.', action: 'pay_each', amount: 50 },
        { id: 'ch16', title: 'Building Loan Matures',           text: 'Your building loan matures. Collect ₹150.', action: 'receive', amount: 150 }
      ];

export const CHEST_CARDS = [
        { id: 'cc1',  title: 'Advance to GO',                   text: 'Advance to GO. Collect ₹200.', action: 'move_to', target: 0, collectGo: true },
        { id: 'cc2',  title: 'Bank Error in Your Favor',        text: 'Bank error in your favor. Collect ₹200.', action: 'receive', amount: 200 },
        { id: 'cc3',  title: "Doctor's Fee",                    text: "Doctor's fee. Pay ₹50.", action: 'pay', amount: 50 },
        { id: 'cc4',  title: 'Sale of Stock',                   text: 'From sale of stock you get ₹50.', action: 'receive', amount: 50 },
        { id: 'cc5',  title: 'Get Out of Jail Free',            text: 'Get Out of Jail Free. This card may be kept until needed or traded.', action: 'goojf', deck: 'chest' },
        { id: 'cc6',  title: 'Go Directly to Jail',             text: 'Go to Jail. Go directly to Jail, do not pass GO, do not collect ₹200.', action: 'gotojail' },
        { id: 'cc7',  title: 'Holiday Fund Matures',            text: 'Holiday fund matures. Receive ₹100.', action: 'receive', amount: 100 },
        { id: 'cc8',  title: 'Income Tax Refund',               text: 'Income tax refund. Collect ₹20.', action: 'receive', amount: 20 },
        { id: 'cc9',  title: 'It Is Your Birthday',             text: 'It is your birthday. Collect ₹10 from every active player.', action: 'collect_each', amount: 10 },
        { id: 'cc10', title: 'Life Insurance Matures',          text: 'Life insurance matures. Collect ₹100.', action: 'receive', amount: 100 },
        { id: 'cc11', title: 'Hospital Fees',                   text: 'Pay hospital fees of ₹100.', action: 'pay', amount: 100 },
        { id: 'cc12', title: 'School Fees',                     text: 'Pay school fees of ₹50.', action: 'pay', amount: 50 },
        { id: 'cc13', title: 'Consultancy Fee',                 text: 'Receive ₹25 consultancy fee.', action: 'receive', amount: 25 },
        { id: 'cc14', title: 'Street Repairs Assessment',       text: 'You are assessed for street repairs: pay ₹40 per house and ₹115 per hotel.', action: 'repairs', houseRate: 40, hotelRate: 115 },
        { id: 'cc15', title: 'Beauty Contest Prize',            text: 'You have won second prize in a beauty contest. Collect ₹10.', action: 'receive', amount: 10 },
        { id: 'cc16', title: 'Inheritance',                     text: 'You inherit ₹100.', action: 'receive', amount: 100 }
      ];

export const DEFAULT_ADVANCED_RULES = {
  freeParkingJackpot: false,
  doubleGoLanding: false,
  noRentInJail: false,
  snakeEyesBonus: false,
  speedDie: false,
  noHousesOnMortgagedGroup: true,
  evenBuildingRule: true,
  auctionOnDecline: true
};

export const VALID_CURRENCIES = ['M$', '$', '₹', 'Rs.', '€', '£'];
